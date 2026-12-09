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

export async function previewKnowledgeDirectory(
  root: string,
  ignorePatterns: readonly string[],
): Promise<KnowledgeSourcePreview> {
  const normalized = normalizeIgnorePatterns(ignorePatterns);
  const deadline = Date.now() + 250;
  let scanned = 0,
    included = 0,
    excluded = 0,
    truncated = false;
  const samples: KnowledgeSourcePreview["samples"] = [];
  const sample = (entry: KnowledgeSourcePreview["samples"][number]) => {
    if (samples.length < 50) samples.push(entry);
  };
  const skip = (path: string, reason: string, rule?: string) => {
    excluded++;
    sample({ path, included: false, reason, ...(rule ? { rule } : {}) });
  };
  const stack = [""];
  while (stack.length) {
    if (scanned >= 2_000 || Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const relDir = stack.pop()!;
    const absDir = relDir ? join(root, relDir) : root;
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (scanned >= 2_000 || Date.now() >= deadline) {
        truncated = true;
        break;
      }
      scanned++;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isDefaultExcludedSegment(entry.name)) {
        skip(relPath, "Excluded by default rule.");
        continue;
      }
      const rule = matchedIgnorePattern(relPath, normalized);
      if (rule) {
        skip(relPath, "Matched ignore pattern.", rule);
        continue;
      }
      const info = await lstat(join(absDir, entry.name)).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink()) skip(relPath, "Symlinks are not indexed.");
      else if (info.isDirectory()) stack.push(relPath);
      else if (!info.isFile()) continue;
      else if (!entry.name.endsWith(".md")) skip(relPath, "Only .md files are indexed.");
      else if (info.size > MAX_KNOWLEDGE_DOC_BYTES) skip(relPath, "Exceeds the 2 MiB size limit.");
      else {
        included++;
        sample({ path: relPath, included: true, reason: "Included Markdown document." });
      }
    }
  }
  return { included, excluded, truncated, samples };
}
