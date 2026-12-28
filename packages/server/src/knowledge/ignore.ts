import { lstat, readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import type { KnowledgeSourcePreview } from "@carmel-agent/shared";

export const DEFAULT_EXCLUDED_SEGMENTS = new Set(["node_modules", "vendor", "dist", "build"]);
export const MAX_KNOWLEDGE_DOC_BYTES = 2 * 1024 * 1024;
const cleanPattern = (raw: string) => raw.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");

export const globMatches = (pattern: string, relativePath: string) =>
  posix.matchesGlob(relativePath, pattern);

export function normalizeIgnorePatterns(patterns: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const raw of patterns) {
    const trimmed = cleanPattern(raw);
    if (trimmed && !trimmed.startsWith("#") && !trimmed.includes("\\") && !out.includes(trimmed))
      out.push(trimmed);
  }
  return out;
}

export function matchedIgnorePattern(
  relativePath: string,
  ignorePatterns: readonly string[],
): string | undefined {
  if (!ignorePatterns.length) return undefined;
  const parts = relativePath.split("/");
  for (const raw of ignorePatterns) {
    const pattern = cleanPattern(raw);
    if (
      pattern &&
      !pattern.startsWith("#") &&
      parts.some((_, i) => globMatches(pattern, parts.slice(0, i + 1).join("/")))
    )
      return pattern;
  }
  return undefined;
}

export const isDefaultExcludedSegment = (segment: string) =>
  !segment || segment.startsWith(".") || DEFAULT_EXCLUDED_SEGMENTS.has(segment);

type WalkEntry = { path: string } & (
  | { included: true; stamp: string }
  | { included: false; reason: string; rule?: string }
);

/** Visits every file and folder a source decides on, without following symlinks. */
export async function* walkKnowledgeDirectory(
  root: string,
  ignorePatterns: readonly string[],
): AsyncGenerator<WalkEntry> {
  const stack = [""];
  while (stack.length) {
    const relDir = stack.pop()!;
    const absDir = relDir ? join(root, relDir) : root;
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = relDir ? `${relDir}/${entry.name}` : entry.name;
      const skip = (reason: string, rule?: string) =>
        ({ path, included: false, reason, rule }) as const;
      if (isDefaultExcludedSegment(entry.name)) {
        yield skip("Excluded by default rule.");
        continue;
      }
      const rule = matchedIgnorePattern(path, ignorePatterns);
      if (rule) {
        yield skip("Matched ignore pattern.", rule);
        continue;
      }
      const info = await lstat(join(absDir, entry.name)).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink()) yield skip("Symlinks are not indexed.");
      else if (info.isDirectory()) stack.push(path);
      else if (!info.isFile()) continue;
      else if (!entry.name.endsWith(".md")) yield skip("Only .md files are indexed.");
      else if (info.size > MAX_KNOWLEDGE_DOC_BYTES) yield skip("Exceeds the 2 MiB size limit.");
      else yield { path, included: true, stamp: `${info.size}:${info.mtimeMs}:${info.ctimeMs}` };
    }
  }
}

export async function previewKnowledgeDirectory(
  root: string,
  ignorePatterns: readonly string[],
): Promise<KnowledgeSourcePreview> {
  const deadline = Date.now() + 250;
  let included = 0,
    excluded = 0,
    truncated = false;
  const samples: KnowledgeSourcePreview["samples"] = [];
  for await (const entry of walkKnowledgeDirectory(root, normalizeIgnorePatterns(ignorePatterns))) {
    if (included + excluded >= 2_000 || Date.now() >= deadline) {
      truncated = true;
      break;
    }
    if (entry.included) included++;
    else excluded++;
    if (samples.length < 50)
      samples.push(
        entry.included
          ? { path: entry.path, included: true, reason: "Included Markdown document." }
          : {
              path: entry.path,
              included: false,
              reason: entry.reason,
              ...(entry.rule ? { rule: entry.rule } : {}),
            },
      );
  }
  return { included, excluded, truncated, samples };
}
